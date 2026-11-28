"""Local OCR layout segmentation. Does not read golden text or expected boxes."""
import cv2,numpy as np
from PIL import Image
def regions(image):
 arr=np.array(image.convert("RGB"));gray=cv2.cvtColor(arr,cv2.COLOR_RGB2GRAY)
 ink=(gray<170).astype("uint8")*255
 count,labels,stats,_=cv2.connectedComponentsWithStats(ink,8)
 noise=np.zeros_like(ink)
 for n in range(1,count):
  if stats[n,cv2.CC_STAT_AREA]<=2:noise[labels==n]=255
 ink[noise>0]=0
 horizontal=cv2.morphologyEx(ink,cv2.MORPH_OPEN,np.ones((1,max(120,image.width//6)),np.uint8))
 vertical=cv2.morphologyEx(ink,cv2.MORPH_OPEN,np.ones((max(120,image.height//6),1),np.uint8))
 rules=cv2.bitwise_or(horizontal,vertical);has_table=bool(np.count_nonzero(horizontal)>image.width//3 and np.count_nonzero(vertical)>image.height//3)
 cleanmask=ink.copy();cleanmask[rules>0]=0
 cleaned=arr.copy();cleaned[(noise>0)|(rules>0)]=255
 ys=np.flatnonzero(np.any(cleanmask>0,axis=1))
 if not len(ys):return []
 # Split columns on a wide interior blank gutter unless table rules require row traversal.
 xs=np.flatnonzero(np.any(cleanmask>0,axis=0));columns=[]
 for x in xs:
  if not columns or x-columns[-1][-1]>max(120,image.width*.09):columns.append([int(x)])
  else:columns[-1].append(int(x))
 if has_table or not columns:columns=[[int(xs[0]),int(xs[-1])]]
 elif len(columns)>1:
  # A page-wide gutter is insufficient: staggered left/right aligned lines are
  # one reading flow. Require simultaneous ink from multiple columns on at least
  # two distinct row bands before treating the gutter as a document column.
  occupancy=np.stack([np.any(cleanmask[:,c[0]:c[-1]+1]>0,axis=1) for c in columns])
  simultaneous=np.flatnonzero(np.sum(occupancy,axis=0)>=2)
  shared_bands=[]
  for y in simultaneous:
   if not shared_bands or y-shared_bands[-1][-1]>12:shared_bands.append([int(y)])
   else:shared_bands[-1].append(int(y))
  if len(shared_bands)<2:columns=[[int(xs[0]),int(xs[-1])]]
  else:columns.reverse() # Same RTL convention for proven side-by-side columns.
 result=[]
 for column in columns:
  x0,x1=column[0],column[-1]+1;active=np.flatnonzero(np.any(cleanmask[:,x0:x1]>0,axis=1));bands=[]
  for y in active:
   if not bands or y-bands[-1][-1]>12:bands.append([int(y)])
   else:bands[-1].append(int(y))
  for band in bands:
   top,bottom=band[0],band[-1]+1
   result.append((Image.fromarray(cleaned[top:bottom,x0:x1]),{"bounds":[x0,top,x1,bottom],"tableRulesDetected":has_table,"columnCount":len(columns)}))
 return result
